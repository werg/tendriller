#!/usr/bin/env node
// Scale harness: grows one notes page through a geometric ladder of sizes (operations, members,
// key rotations) by seeding from Node peers, and measures it at every rung (see the option list below and scripts/bench/README.md, "Scale harness").
//
//   node scripts/bench/scale/run.mjs --dir DIR [--ops 1k,10k,50k] [--members 50,200,500] [--removals 1,4,12]
//     [--root BUILD] [--authors 4] [--wave 1500] [--cold-runs 1] [--no-browser] [--out FILE] [--port 8830] [--front-port 8831]
//     [--min-text 80] [--max-text 1200] [--large-every 0] [--large-bytes 262144] [--seed 1] [--checkpoint-every 0]
import { fork } from 'node:child_process';
import { mkdir, readFile, readdir, writeFile, stat } from 'node:fs/promises';
import { cpus, loadavg } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { setGlobalDispatcher } from 'undici';
import { createLocalDispatcher } from '../../first-app-fixture.mjs';
import { hostLog as createHostLog } from '../host.mjs';
import { launchBrowser, measureLoad, newProfile, throttlePage } from '../browser.mjs';
import { backgroundAfterFirstData, watchHistory } from '../large-page.mjs';
import { aggregateRoutes } from '../stats.mjs';
import { openScaleWorld } from './world.mjs';
import { authorStream, parseCounts, PLAN_DEFAULTS } from './plan.mjs';

const { values } = parseArgs({ options: {
  dir: { type: 'string' }, root: { type: 'string' }, out: { type: 'string' }, port: { type: 'string', default: '8830' }, 'front-port': { type: 'string', default: '8831' },
  ops: { type: 'string', default: '1k,10k' }, members: { type: 'string', default: '50,200' }, removals: { type: 'string', default: '1,4' },
  authors: { type: 'string', default: '4' }, wave: { type: 'string', default: '1500' }, 'cold-runs': { type: 'string', default: '1' },
  'no-browser': { type: 'boolean' }, 'phone-cpu': { type: 'string', default: '0' }, seed: { type: 'string', default: '1' },
  'min-text': { type: 'string' }, 'max-text': { type: 'string' }, 'large-every': { type: 'string' }, 'large-bytes': { type: 'string' },
  'admit-batch': { type: 'string', default: '25' }, 'admit-concurrency': { type: 'string', default: '1' }, 'probe-admissions': { type: 'string', default: '1' }, 'visit-timeout': { type: 'string', default: '600000' },
  'checkpoint-every': { type: 'string', default: '0' }, 'no-checkpoint': { type: 'boolean' }, 'pq-members': { type: 'string', default: 'all' },
} });
// The measured product build (dist/, server/public); the harness itself always runs from this checkout.
const root = resolve(values.root ?? join(import.meta.dirname, '../../..'));
if (!values.dir) throw Error('--dir DIR is required (the world directory; reused when it exists)');
const directory = resolve(values.dir);
const port = Number(values.port), frontPort = Number(values['front-port']);
const ladder = { ops: parseCounts(values.ops), members: parseCounts(values.members), removals: parseCounts(values.removals) };
const rungs = Math.max(ladder.ops.length, ladder.members.length, ladder.removals.length);
const at = (list, index) => list[Math.min(index, list.length - 1)];
const plan = { ...PLAN_DEFAULTS, seed: Number(values.seed), authors: Number(values.authors),
  ...(values['min-text'] ? { minText: Number(values['min-text']) } : {}), ...(values['max-text'] ? { maxText: Number(values['max-text']) } : {}),
  ...(values['large-every'] ? { largeEvery: Number(values['large-every']) } : {}), ...(values['large-bytes'] ? { largeBytes: Number(values['large-bytes']) } : {}) };
const wave = Number(values.wave), coldRuns = Number(values['cold-runs']), visitTimeout = Number(values['visit-timeout']);
const outPath = resolve(values.out ?? join(directory, `scale-${new Date().toISOString().replace(/[:.]/g, '-')}.json`));
const log = message => console.log(`[${new Date().toISOString().slice(11, 23)}] ${message}`);
const sleep = ms => new Promise(done => setTimeout(done, ms));
setGlobalDispatcher(createLocalDispatcher());
await mkdir(directory, { recursive: true });

// --- Peers (child processes)
const peers = [];
function startPeer({ role, label, world, storeDir, extra = {} }) {
  const child = fork(join(import.meta.dirname, 'peer.mjs'), [], {
    execArgv: ['--import', world.preload, '--max-old-space-size=8192',
      ...(process.env.SCALE_CPU_PROF ? ['--cpu-prof', '--cpu-prof-dir', join(directory, 'profiles', label)] : [])],
    env: { ...process.env, SCALE_PEER_CONFIG: JSON.stringify({ app: world.app, pageUrl: world.page.page_url, port, applicationId: world.page.applicationId,
      cookie: world.cookie, storeDir, role, label, slug: world.page.slug, ...extra }) },
    stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
  });
  const pending = new Map(); let next = 0;
  const events = [];
  let readyResolve;
  const ready = new Promise((resolve, reject) => { readyResolve = resolve; child.once('exit', code => reject(Error(`${label} exited ${code}`))); });
  ready.catch(() => {});
  const peer = { role, label, child, events, ready, _ready: value => readyResolve(value),
    call(cmd, args, timeoutMs = 3_600_000) {
      const id = ++next;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => { pending.delete(id); reject(Error(`${label} ${cmd} timed out`)); }, timeoutMs);
        pending.set(id, { resolve, reject, timer });
        child.send({ id, cmd, args });
      });
    } };
  child.on('message', message => {
    if (message.event) {
      if (message.event === 'ready') peer._ready(message.keys);
      else { events.push(message); if (events.length > 2000) events.shift(); if (/unhandled/.test(message.event) || message.kind === 'admit-failed') log(`${label}: ${JSON.stringify(message).slice(0, 400)}`); }
      return;
    }
    const item = pending.get(message.id); if (!item) return;
    pending.delete(message.id); clearTimeout(item.timer);
    message.ok ? item.resolve(message.value) : item.reject(Error(`${label}: ${message.error}`));
  });
  child.on('exit', code => { for (const item of pending.values()) { clearTimeout(item.timer); item.reject(Error(`${label} exited (${code})`)); } pending.clear(); });
  peers.push(peer);
  return peer;
}

/** Workerd (Miniflare) processes under this one, and their resident memory. */
async function workerdMemory() {
  const rows = [];
  for (const pid of await readdir('/proc').catch(() => [])) {
    if (!/^\d+$/.test(pid)) continue;
    const status = await readFile(`/proc/${pid}/status`, 'utf8').catch(() => null);
    if (!status || !/^Name:\s+workerd/m.test(status)) continue;
    let parent = Number(/^PPid:\s+(\d+)/m.exec(status)?.[1]), mine = false;
    for (let depth = 0; depth < 6 && parent > 1; depth++) {
      if (parent === process.pid) { mine = true; break; }
      const up = await readFile(`/proc/${parent}/status`, 'utf8').catch(() => '');
      parent = Number(/^PPid:\s+(\d+)/m.exec(up)?.[1]);
    }
    if (mine) rows.push({ pid: Number(pid), rssKiB: Number(/^VmRSS:\s+(\d+)/m.exec(status)?.[1]), hwmKiB: Number(/^VmHWM:\s+(\d+)/m.exec(status)?.[1]) });
  }
  return rows;
}
async function dirBytes(path) {
  let total = 0;
  for (const entry of await readdir(path, { withFileTypes: true, recursive: true }).catch(() => []))
    if (entry.isFile()) total += (await stat(join(entry.parentPath ?? entry.path, entry.name)).catch(() => ({ size: 0 }))).size;
  return total;
}

const result = { format: 'tendriller-scale-v1', startedAt: new Date().toISOString(), options: { ladder, plan, wave, coldRuns, port, frontPort },
  environment: { cpus: cpus().length, loadAverageAtStart: loadavg(), node: process.version }, setup: {}, rungs: [], failures: [] };
const save = async () => { await mkdir(resolve(outPath, '..'), { recursive: true }); await writeFile(outPath, JSON.stringify(result, null, 2) + '\n'); };

let world, browser, admin;
try {
  // --- World and the admin peer (admitted by the owner's first browser, which then closes)
  const started = Date.now();
  world = await openScaleWorld({ root, directory, port, frontPort, log });
  const hostLog = createHostLog(world.service);
  result.setup.worldMs = Date.now() - started; result.setup.page = world.page; result.setup.reopened = world.reopened;
  const statePath = join(directory, 'scale-state.json');
  const state = world.reopened ? JSON.parse(await readFile(statePath, 'utf8')) : { opsDone: 0, members: [], removed: [], authorKeys: [], streams: null, probes: 0 };
  admin = startPeer({ role: 'admin', label: 'admin', world, storeDir: join(directory, 'peers/admin'),
    extra: values['no-checkpoint'] ? { checkpointDefaults: { minOps: 1e12 } } : {} });
  await admin.ready;
  log(`scale: admin peer opens the page`);
  result.setup.adminOpen = await admin.call('open');
  result.setup.adminAdmitted = await admin.call('waitAdmitted', { admin: true, timeoutMs: 180_000 });
  log(`scale: admin admitted (${JSON.stringify(result.setup.adminAdmitted)})`);
  if (world.browser) { await world.browser.close(); world.browser = null; }

  // --- Authors: keys first, admitted directly by the admin (writers), then open.
  const authorCount = plan.authors;
  const authors = [];
  for (let index = 0; index < authorCount; index++) authors.push(startPeer({ role: 'author', label: `author${index}`, world, storeDir: join(directory, `peers/author${index}`) }));
  const authorKeys = await Promise.all(authors.map(peer => peer.ready));
  const fresh = authorKeys.filter(key => !state.authorKeys.includes(key.publicKey));
  if (fresh.length) {
    result.setup.authorAdmit = await admin.call('admit', { members: fresh.map(key => ({ ...key, writer: true })), label: 'scale author' });
    state.authorKeys.push(...fresh.map(key => key.publicKey));
  }
  const opened = await Promise.all(authors.map(peer => peer.call('open')));
  await Promise.all(authors.map(peer => peer.call('waitAdmitted', { timeoutMs: 300_000 })));
  result.setup.authorsOpen = opened;
  log(`scale: ${authorCount} authors admitted and open`);

  // Streams resume from the saved per-author op counts (deterministic regeneration).
  const streams = Array.from({ length: authorCount }, (_, index) => authorStream(plan, index));
  if (state.streams) for (const [index, count] of state.streams.entries()) { let left = count; while (left > 0) { const n = Math.min(left, 10_000); streams[index].next(n); left -= n; } }
  const peerSession = await import(pathToFileURL(join(world.app, 'node_modules/@chronolog/peer-session/index.mjs')).href);
  const pqMembers = values['pq-members'] === 'all';
  async function syntheticMember() {
    const identity = await peerSession.createSigningIdentity();
    const wrap = await peerSession.createWrapKeyPair();
    return { publicKey: identity.publicKey, wrapKey: wrap.publicKey, ...(pqMembers ? { pqWrapKey: peerSession.createPqWrapKeyPair().publicKey } : {}) };
  }
  const saveState = async () => { state.streams = streams.map(stream => stream.state.emitted); await writeFile(statePath, JSON.stringify(state)); };

  if (world.reopened) browser = null;
  if (!values['no-browser']) browser = await launchBrowser({ certificatePin: world.front.certificatePin, port, frontPort: world.front.port });

  for (let rung = 0; rung < rungs; rung++) {
    const target = { ops: at(ladder.ops, rung), members: at(ladder.members, rung), removals: at(ladder.removals, rung) };
    const row = { rung, target, grow: { waves: [], admits: [], removals: [], checkpoints: [] } };
    result.rungs.push(row);
    const rungSeq = await hostLog.seq();
    const growStarted = Date.now();
    log(`scale: rung ${rung}: grow to ${target.ops} ops, ${target.members} members, ${target.removals} removals`);
    const opsToDo = Math.max(0, target.ops - state.opsDone);
    const waves = Math.max(1, Math.ceil(opsToDo / wave));
    const membersToDo = Math.max(0, target.members - state.members.length), removalsToDo = Math.max(0, target.removals - state.removed.length);
    for (let w = 0; w < waves; w++) {
      // Ops: this wave's share across authors, in parallel.
      const count = Math.floor(opsToDo * (w + 1) / waves) - Math.floor(opsToDo * w / waves);
      if (count > 0) {
        const t0 = Date.now();
        // SCALE_PROFILE_ADMIN=1: an in-process CPU profile of the admin for each wave (authoring + catch-up).
        if (process.env.SCALE_PROFILE_ADMIN) await admin.call('profile', { action: 'start' });
        const heldBefore = (await admin.call('stats')).held.private;
        const shares = authors.map((_, index) => Math.floor(count * (index + 1) / authorCount) - Math.floor(count * index / authorCount));
        const outcomes = await Promise.all(authors.map((peer, index) => shares[index] ? peer.call('author', { inputs: streams[index].next(shares[index]) }) : null));
        const rejections = outcomes.flatMap(outcome => outcome?.rejections ?? []);
        if (rejections.length) {
          result.failures.push({ rung, wave: w, kind: 'rejections', count: rejections.length, codes: [...new Set(rejections)], stuck: outcomes.flatMap(outcome => outcome?.stuck ?? []).slice(0, 4) });
          log(`scale: rung ${rung} wave ${w + 1}: ${rejections.length} ops not accepted (${[...new Set(rejections)]}); ${JSON.stringify(outcomes.flatMap(outcome => outcome?.stuck ?? [])[0] ?? null).slice(0, 700)}`);
        }
        state.opsDone += count;
        // The admin (checkpoint writer, member that admits new devices) keeps up with every op.
        const authored = Date.now() - t0;
        // Every op this wave is one envelope the admin must now hold too.
        const held = await admin.call('waitHeld', { count: heldBefore + count, timeoutMs: 1_800_000 }).catch(error => ({ error: String(error.message).slice(0, 300) }));
        if (process.env.SCALE_PROFILE_ADMIN) await admin.call('profile', { action: 'stop', path: join(directory, 'profiles', `admin-rung${rung}-wave${w}-${state.opsDone}.cpuprofile`) });
        row.grow.waves.push({ ops: count, authoredMs: authored, adminCatchUpMs: held.ms ?? null, error: held.error ?? null, authors: outcomes.map(o => o && { authoredMs: o.authoredMs, submitMs: o.submitMs, waitMs: o.waitMs, totalMs: o.totalMs, counters: o.counters }) });
        log(`scale: rung ${rung} wave ${w + 1}/${waves}: ${state.opsDone} ops (${count} in ${authored} ms, admin caught up in ${held.ms ?? held.error} ms)`);
      }
      // Members admitted in batches, spread over the waves.
      const admitNow = Math.floor(membersToDo * (w + 1) / waves) - Math.floor(membersToDo * w / waves);
      for (let done = 0; done < admitNow;) {
        const batch = Math.min(Number(values['admit-batch']), admitNow - done);
        const members = []; for (let i = 0; i < batch; i++) members.push(await syntheticMember());
        const outcome = await admin.call('admit', { members, concurrency: Number(values['admit-concurrency']) });
        row.grow.admits.push({ count: batch, membersBefore: state.members.length, ...outcome });
        state.members.push(...members.map(member => member.publicKey));
        done += batch;
      }
      if (admitNow) log(`scale: rung ${rung}: ${state.members.length} members (last batch ${JSON.stringify(row.grow.admits.at(-1)?.perMemberMs)})`);
      // Removals (key rotations), spread over the waves.
      const removeNow = Math.floor(removalsToDo * (w + 1) / waves) - Math.floor(removalsToDo * w / waves);
      for (let r = 0; r < removeNow; r++) {
        const key = state.members.find(member => !state.removed.includes(member));
        if (!key) break;
        const outcome = await admin.call('remove', { publicKey: key }).catch(error => ({ error: String(error.message).slice(0, 600) }));
        row.grow.removals.push({ members: state.members.length - state.removed.length, ...outcome });
        if (outcome.error) { result.failures.push({ rung, kind: 'removal', error: outcome.error }); log(`scale: removal FAILED: ${outcome.error}`); break; }
        state.removed.push(key);
        log(`scale: removal ${state.removed.length}: ${outcome.signedMs} ms, ops ${JSON.stringify(outcome.opBytes)}, epoch ${outcome.epochAfter}`);
      }
      const every = Number(values['checkpoint-every']);
      if (every > 0 && (w + 1) % every === 0) row.grow.checkpoints.push(await admin.call('checkpoint').catch(error => ({ error: String(error.message).slice(0, 300) })));
      await saveState();
    }
    row.growMs = Date.now() - growStarted;
    row.hostGrow = summarizeHost(await hostLog.since(rungSeq));
    await save();

    // --- Measure
    const measureSeq = await hostLog.seq();
    row.admin = await admin.call('stats');
    row.authorsStats = await Promise.all(authors.map(peer => peer.call('stats').then(({ net, counters, checkpoints, ...rest }) => ({ ...rest, net: { requests: net.requests, bytesIn: net.bytesIn, bytesOut: net.bytesOut, ms: Math.round(net.ms) } }))));
    row.checkpoint = values['no-checkpoint'] ? null : await admin.call('checkpoint').catch(error => ({ error: String(error.message).slice(0, 600) }));
    log(`scale: rung ${rung}: checkpoint ${JSON.stringify(row.checkpoint)}`);
    row.storage = { hostStateBytes: await dirBytes(join(directory, 'host-state')), adminStoreBytes: await dirBytes(join(directory, 'peers/admin')) };
    row.workerd = await workerdMemory();
    // A new owner-account device (Node) enrolls; the online admin admits it (host-attested auto-admission).
    row.probes = [];
    for (let p = 0; p < Number(values['probe-admissions']); p++) {
      const probe = startPeer({ role: 'admin', label: `probe${state.probes}`, world, storeDir: join(directory, `peers/probe${state.probes++}`), extra: { checkpointDefaults: { minOps: 1e12 } } });
      await probe.ready;
      const t0 = Date.now();
      try {
        const openedProbe = await probe.call('open');
        const admitted = await probe.call('waitAdmitted', { timeoutMs: 600_000 });
        const adminNotes = await admin.call('notes');
        const notes = adminNotes.count;
        if (adminNotes.error) { result.failures.push({ rung, kind: 'admin-notes', error: adminNotes.error }); log(`scale: rung ${rung}: the admin's notes query failed: ${adminNotes.error}`); }
        const current = await probe.call('waitNotes', { count: notes, timeoutMs: 600_000 }).catch(error => ({ error: String(error.message).slice(0, 200) }));
        const stats = await probe.call('stats');
        row.probes.push({ openMs: openedProbe.openMs, genesisMs: openedProbe.genesisMs, admittedMs: Date.now() - t0, admittedAfterOpenMs: admitted.ms, dataMs: current.ms ?? null, dataError: current.error ?? null, notes,
          held: stats.held, history: stats.history, snapshot: stats.snapshot, controlSnapshot: stats.controlSnapshot, rss: stats.rss, net: { requests: stats.net.requests, bytesIn: stats.net.bytesIn, bytesOut: stats.net.bytesOut } });
      } catch (error) { row.probes.push({ error: String(error.message).slice(0, 600), afterMs: Date.now() - t0 }); result.failures.push({ rung, kind: 'probe', error: String(error.message).slice(0, 300) }); }
      await probe.call('close').catch(() => {});
      log(`scale: rung ${rung}: probe admission ${JSON.stringify(row.probes.at(-1)).slice(0, 300)}`);
    }
    if (browser) {
      row.visits = [];
      for (let v = 0; v < coldRuns; v++) {
        const visit = await coldVisit({ browser, world, hostLog, timeoutMs: visitTimeout, label: `rung${rung}-cold${v}` }).catch(error => ({ error: String(error?.stack ?? error).slice(0, 800) }));
        row.visits.push(visit);
        if (visit.error) result.failures.push({ rung, kind: 'visit', error: visit.error.slice(0, 300) });
        log(`scale: rung ${rung}: cold visit ${JSON.stringify(visit.cold?.metrics ? pick(visit.cold.metrics) : visit).slice(0, 500)}`);
        log(`scale: rung ${rung}: warm reopen ${JSON.stringify(visit.warm?.metrics ? pick(visit.warm.metrics) : null).slice(0, 300)}`);
      }
    }
    row.hostMeasure = summarizeHost(await hostLog.since(measureSeq));
    row.admin = await admin.call('stats');
    row.workerdAfter = await workerdMemory();
    await save();
  }
  log(`scale: done; result ${outPath}`);
} catch (error) {
  result.failures.push({ kind: 'fatal', error: String(error?.stack ?? error).slice(0, 2000) });
  log(`scale: FAILED ${String(error?.stack ?? error).slice(0, 2000)}`);
  process.exitCode = 1;
} finally {
  result.finishedAt = new Date().toISOString();
  result.environment.loadAverageAtEnd = loadavg();
  await save().catch(() => {});
  await Promise.all(peers.map(peer => peer.call('close', {}, 20_000).catch(() => {})));
  // A peer exits by itself after close (and then writes its --cpu-prof profile); kill only stragglers.
  await Promise.all(peers.map(peer => peer.child.exitCode !== null || peer.child.signalCode !== null ? null
    : new Promise(resolve => { const timer = setTimeout(resolve, 30_000); peer.child.once('exit', () => { clearTimeout(timer); resolve(); }); })));
  for (const peer of peers) try { if (peer.child.exitCode === null) peer.child.kill(); } catch {}
  await browser?.close().catch(() => {});
  await world?.browser?.close().catch(() => {});
  await world?.host.dispose().catch(() => {});
  await world?.front?.close().catch(() => {});
  setTimeout(() => process.exit(process.exitCode ?? 0), 500).unref();
}

function pick(metrics) {
  const keys = ['dataRendered', 'tendrilReady', 'canAuthor', 'historyCurrent', 'snapshotVerified', 'backgroundMs', 'backgroundBytes', 'requests', 'requestBytes', 'snapshotBytes', 'indexedDbBytes'];
  return Object.fromEntries(keys.filter(key => key in metrics).map(key => [key, metrics[key]]));
}

function summarizeHost(items) {
  const routes = aggregateRoutes(items);
  const total = { requests: items.length, bytes: items.reduce((sum, item) => sum + (item.bytes || 0), 0), requestBytes: items.reduce((sum, item) => sum + (item.requestBytes || 0), 0),
    ms: Math.round(items.reduce((sum, item) => sum + (Number.isFinite(item.ms) ? item.ms : 0), 0)) };
  return { total, routes: routes.slice(0, 25) };
}

/** A fresh Chromium profile (new owner-account device) opens the page: first data, history current, then a warm reopen. */
async function coldVisit({ browser, world, hostLog, timeoutMs, label }) {
  // The page lists the newest page of notes (`page`), not all of them (`count`).
  const expected = (await admin.call('notes')).page ?? 0;
  const profile = await newProfile(browser, { label, expected });
  await profile.context.addInitScript(watchHistory);
  try {
    const page = await profile.context.newPage();
    const cold = await measureLoad({ profile, page, url: world.page.page_url, hostLog, timeoutMs });
    await settle(page, cold, profile, timeoutMs);
    cold.metrics.indexedDbBytes = await page.evaluate(async () => (await navigator.storage?.estimate?.())?.usage ?? null).catch(() => null);
    cold.metrics.expectedNotes = expected; cold.metrics.renderedNotes = cold.notes;
    const coldOut = slim(cold);
    await page.close();
    const reopen = await profile.context.newPage();
    const warm = await measureLoad({ profile, page: reopen, url: world.page.page_url, hostLog, timeoutMs });
    await settle(reopen, warm, profile, timeoutMs);
    warm.metrics.indexedDbBytes = await reopen.evaluate(async () => (await navigator.storage?.estimate?.())?.usage ?? null).catch(() => null);
    await reopen.close();
    return { cold: coldOut, warm: slim(warm), errors: profile.errors };
  } finally { await profile.context.close().catch(() => {}); }
}
function slim(load) { return ({ metrics: load.metrics, timedOut: load.timedOut, notes: load.notes, backgroundSettled: load.backgroundSettled, backgroundSpans: load.backgroundSpans,
  historyTransitions: load.historyTransitions?.slice(0, 40), hostRoutes: aggregateRoutes(load.hostItems ?? []).slice(0, 20),
  waterfall: load.waterfall?.rows?.slice(0, 80), perfSpans: load.perf?.spans ?? null }); }

/** As run.mjs `settle`: wait until history is current and adopted bundles verified, then record the background work. */
async function settle(page, load, profileValue, timeoutMs) {
  const settled = await page.waitForFunction(() => { const marks = window.__bench?.marks ?? {};
    return 'historyCurrent' in marks && (!('snapshotProvisional' in marks) || 'snapshotVerified' in marks)
      && (!('controlSnapshotProvisional' in marks) || 'controlSnapshotVerified' in marks); }, null, { timeout: timeoutMs, polling: 100 }).then(() => true, () => false);
  const after = await page.evaluate(() => { let perf = null; try { perf = window.tendril?.perf?.() ?? null; } catch {}
    return { marks: { ...window.__bench?.marks }, transitions: window.__benchHistory ?? [], entries: perf ? JSON.parse(JSON.stringify(perf.entries)) : [], notes: document.querySelectorAll('#notes li').length }; });
  const round = value => Number.isFinite(value) ? Math.round(value * 10) / 10 : null;
  const { historyCurrent, snapshotProvisional, snapshotVerified, controlSnapshotProvisional, controlSnapshotVerified, dataRendered } = after.marks;
  const background = backgroundAfterFirstData({ requests: profileValue.requests, entries: after.entries, timeOrigin: load.timeOrigin, dataRendered: load.metrics.dataRendered,
    until: Math.max(historyCurrent ?? -Infinity, snapshotVerified ?? -Infinity, controlSnapshotVerified ?? -Infinity) });
  const { backgroundSpans, ...numbers } = background ?? {};
  Object.assign(load.metrics, { historyCurrent: round(historyCurrent), snapshotProvisional: round(snapshotProvisional), snapshotVerified: round(snapshotVerified),
    controlSnapshotProvisional: round(controlSnapshotProvisional), controlSnapshotVerified: round(controlSnapshotVerified), dataRenderedLate: round(dataRendered), notesAfterSettle: after.notes, ...numbers });
  Object.assign(load, { backgroundSettled: settled, backgroundSpans: backgroundSpans ?? {}, historyTransitions: after.transitions.map(item => ({ ...item, t: round(item.t) })) });
  return load;
}
